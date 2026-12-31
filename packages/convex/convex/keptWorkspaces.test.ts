// Replaced Vault values and expired temporary sessions of the workspaces named in kept_workspaces stay (lib/recordsKept
// keptWorkspaces); every other workspace's go on being deleted, and once a workspace is off the list its own go too.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { reviveOnActivity } from "./lib/accessKeys";
import { KEPT_WORKSPACES_KEY, keptWorkspaces } from "./lib/recordsKept";
import { ANA_TOKEN, api, seed, useVaultTestEnv } from "./secrets.testkit";
import { convOf, deleteNow, due, markNow, phase, pressNow, rowOf, setup, sleep, sweep, temporary, type World } from "./temporarySessions.testkit";

setDefaultTimeout(60_000);
useVaultTestEnv();

let spy: { mockRestore(): void } | undefined;
afterEach(() => { spy?.mockRestore(); spy = undefined; });
const errors = () => {
  const lines: string[] = [];
  spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  return lines;
};
const keep = (t: any, ...workspaces: string[]) => t.mutation(internal.sessionDelete.setKeptWorkspaces, { workspaces });
const raw = (t: any, value: string) => t.run((ctx: any) => ctx.db.insert("system_config", { key: KEPT_WORKSPACES_KEY, value, updated_at: 1 }));
const BROKEN = ["{oops", '{"a":1}', '["team:nobody"]', '["everyone"]', ""];

/** One secret of Acme and one of Ana's own, each with a replaced value whose 7 days are up. */
async function vault() {
  const s = await seed();
  const { t, as, ana, acme } = s;
  for (const [name, where] of [["team-key", { team_id: acme }], ["own-key", { personal: true }]] as const) {
    await as(ana).action(api.secrets.create, { name, kind: "key", payload: { value: `${name}-value-1` }, ...where });
    await as(ana).action(api.secrets.rotate, { ref: name, payload: { value: `${name}-value-2` } });
  }
  await t.run(async (ctx: any) => { for (const r of await ctx.db.query("secret_versions").collect()) await ctx.db.patch(r._id, { expires_at: Date.now() - 1 }); });
  const purge = (args: any = {}) => t.mutation(internal.secrets.purgeExpiredVersions, args);
  const stored = () => t.run(async (ctx: any) => {
    const out: Record<string, number> = { "team-key": 0, "own-key": 0 };
    for (const r of await ctx.db.query("secret_versions").collect()) if (await ctx.db.get(r.value_id)) out[(await ctx.db.get(r.secret_id)).name]!++;
    return out;
  });
  const count = async (ref: string) => (await as(ana).query(api.secrets.show, { ref })).version_count;
  return { ...s, purge, stored, count };
}

test("a listed workspace's replaced value stays stored, is offered to nobody, and goes once the workspace is off the list", async () => {
  const w = await vault();
  await keep(w.t, `team:${w.acme}`);
  const feed = async () => (await w.t.query(api.secrets.redactionVersion, { api_token: ANA_TOKEN })).version;
  const before = await feed();
  expect(await w.purge()).toEqual({ purged: 1 });
  expect(await w.stored()).toEqual({ "team-key": 1, "own-key": 0 });
  // To everyone it is gone as before: no count, no version, no restore.
  expect([await w.count("team-key"), await w.count("own-key")]).toEqual([0, 0]);
  expect(await w.as(w.ana).query(api.secrets.versions, { ref: "team-key" })).toEqual([]);
  expect(await w.as(w.ana).action(api.secrets.restore, { ref: "team-key" })).toMatchObject({ error: expect.stringMatching(/no earlier value/) });
  // The daemons' redaction feed is asked to reload, as after a purge.
  expect(await feed()).not.toBe(before);
  // A second pass changes nothing, and a new version is counted beside the kept one.
  expect(await w.purge()).toEqual({ purged: 0 });
  await w.as(w.ana).action(api.secrets.rotate, { ref: "team-key", payload: { value: "team-key-value-3" } });
  expect(await w.count("team-key")).toBe(1);
  await keep(w.t);
  expect(await w.purge()).toEqual({ purged: 1 });
  expect(await w.stored()).toEqual({ "team-key": 1, "own-key": 0 });
  expect(await w.count("team-key")).toBe(1);
});

test("a full page of kept values does not hold up the others, and the passes end", async () => {
  const w = await vault();
  await keep(w.t, `team:${w.acme}`);
  await w.t.run(async (ctx: any) => {
    const [teamVer] = (await ctx.db.query("secret_versions").collect()).filter((r: any) => r.workspace === `team:${w.acme}`);
    const { _id, _creationTime, ...copy } = teamVer;
    for (let i = 0; i < 450; i++) await ctx.db.insert("secret_versions", { ...copy, expires_at: 1000 + i });
  });
  const pages: any[] = [];
  let args: any = {};
  for (let i = 0; i < 6 && args; i++) {
    pages.push((await w.purge(args)).purged);
    args = await w.t.run(async (ctx: any) => {
      const jobs = (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /purgeExpiredVersions/.test(j.name));
      return jobs.length > pages.length - 1 ? jobs[jobs.length - 1].args[0] : null;
    });
  }
  expect(pages).toEqual([0, 0, 1]);
  expect((await w.stored())["own-key"]).toBe(0);
});

test("deleting a secret takes its kept values at once", async () => {
  const w = await vault();
  await keep(w.t, `team:${w.acme}`);
  await w.purge();
  expect(await w.as(w.ana).mutation(api.secrets.remove, { ref: "team-key" })).toMatchObject({ removed: true });
  expect((await w.t.run((ctx: any) => ctx.db.query("secret_versions").collect())).length).toBe(0);
});

/** A team session and a personal one, both expired with their day up. */
async function sessions() {
  const w = await setup();
  const team = await temporary(w, 2 * 3_600_000);
  const own = await temporary(w, 2 * 3_600_000, { team_id: undefined });
  await sweep(w.t);
  expect([await phase(w.t, team), await phase(w.t, own)]).toEqual(["expired", "expired"]);
  await due(w.t);
  const there = async () => ({ team: !!(await convOf(w.t, team)), own: !!(await convOf(w.t, own)) });
  return { ...w, conv: { team, own }, there };
}

for (const [name, list, want] of [
  ["nothing", () => [], { team: false, own: false }],
  ["the team", (w: World) => [`team:${w.team}`], { team: true, own: false }],
  ["the person", (w: World) => [`user:${w.me}`], { team: false, own: true }],
] as const) {
  test(`with ${name} listed, the sweep deletes the expired sessions of all others`, async () => {
    const w = await sessions();
    await keep(w.t, ...list(w));
    await sweep(w.t);
    expect(await w.there()).toEqual(want);
    await keep(w.t);
    await sweep(w.t);
    expect(await w.there()).toEqual({ team: false, own: false });
  });
}

test("a delete already under way stops at its next pass, and sessions still expire", async () => {
  const w = await sessions();
  await keep(w.t, `team:${w.team}`);
  const id = await w.t.run(async (ctx: any) => (await ctx.db.query("temporary_sessions").collect()).find((r: any) => r.conversation_id === w.conv.team)._id);
  await w.t.run((ctx: any) => ctx.db.patch(id, { phase: "deleting" }));
  expect(await w.t.mutation(internal.sessionDelete.purgeTemporary, { row_id: id })).toEqual({ status: "kept" });
  const idle = await temporary(w, 2 * 3_600_000);
  await sweep(w.t);
  expect(await phase(w.t, idle)).toBe("expired");
  expect((await w.there()).team).toBe(true);
});

const logs = () => {
  const lines: string[] = [];
  spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  return lines;
};
const requestLines = (lines: string[]) => lines.filter((l) => l.startsWith("kept sessions:"));

test("a session its person asked to delete goes after its day although its team is listed, and the log counts it once", async () => {
  const w = await setup();
  const conv = await temporary(w, 0);
  await keep(w.t, `team:${w.team}`);
  expect(await deleteNow(w, conv)).toMatchObject({ status: "expired" });
  const said = logs();
  await sweep(w.t);
  expect(!!(await convOf(w.t, conv))).toBe(true);
  await due(w.t);
  await sweep(w.t);
  expect(await convOf(w.t, conv)).toBeNull();
  expect(requestLines(said)).toEqual(["kept sessions: a person's own request deleted 1 session"]);
});

test("the request counts too when the session had expired by itself, or its delete was already under way", async () => {
  for (const at of ["expired", "deleting"]) {
    const w = await sessions();
    await keep(w.t, `team:${w.team}`);
    await sweep(w.t);
    expect((await w.there()).team).toBe(true);
    if (at === "deleting") await w.t.run(async (ctx: any) => { for (const r of await ctx.db.query("temporary_sessions").collect()) if (r.conversation_id === w.conv.team) await ctx.db.patch(r._id, { phase: "deleting" }); });
    const before = (await rowOf(w.t, w.conv.team)).delete_at;
    expect(await deleteNow(w, w.conv.team)).toMatchObject({ status: "expired", delete_at: before });
    await sweep(w.t);
    expect((await w.there()).team).toBe(false);
  }
});

test("a missing press, one made long ago, or one a newer press has passed, is no request on a session that expired by itself", async () => {
  const w = await sessions();
  await keep(w.t, `team:${w.team}`);
  await sweep(w.t);
  const send = (press: any) => w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: w.conv.team, press });
  expect(await send(await pressNow(w, w.conv.team, { at: Date.now() - 24 * 3_600_000 }))).toMatchObject({ status: "expired" });
  // An older client names no press, and a malformed one is dropped on the way.
  expect(await send(undefined)).toMatchObject({ status: "expired" });
  const late = await pressNow(w, w.conv.team);
  const row = (await rowOf(w.t, w.conv.team))._id;
  await w.t.run((ctx: any) => ctx.db.patch(row, { seqs: [{ w: late.window, s: late.seq + 1 }] }));
  expect(await send(late)).toMatchObject({ status: "expired", replay: true });
  expect((await rowOf(w.t, w.conv.team)).delete_requested).toBeUndefined();
  await sweep(w.t);
  expect((await w.there()).team).toBe(true);
  await deleteNow(w, w.conv.team, "win-B");
  await sweep(w.t);
  expect((await w.there()).team).toBe(false);
});

const BACK: [string, (w: World, conv: any) => Promise<unknown>][] = [
  ["Keep, marked again", async (w, conv) => { await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv }); expect((await rowOf(w.t, conv)).delete_requested).toBeUndefined(); await markNow(w, conv); }],
  ["new words in it", (w, conv) => w.t.run(async (ctx: any) => reviveOnActivity(ctx, await ctx.db.get(conv), Date.now() + 1_000))],
];
for (const [name, back] of BACK) {
  test(`a request taken back (${name}) no longer counts when the session expires by idling`, async () => {
    const w = await setup();
    const conv = await temporary(w, 0);
    await keep(w.t, `team:${w.team}`);
    await deleteNow(w, conv);
    await back(w, conv);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "active" });
    expect((await rowOf(w.t, conv)).delete_requested).toBeUndefined();
    const [row, before] = [(await rowOf(w.t, conv))._id, Date.now() - 2 * 3_600_000];
    await w.t.run(async (ctx: any) => { await ctx.db.patch(conv, { updated_at: before }); await ctx.db.patch(row, { created_at: before, revived_at: undefined }); });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await due(w.t);
    await sweep(w.t);
    expect(!!(await convOf(w.t, conv))).toBe(true);
  });
}

test("with a setting that cannot be read, a requested delete still goes and no other", async () => {
  errors();
  const w = await sessions();
  await raw(w.t, BROKEN[0]!);
  await deleteNow(w, w.conv.team);
  await sweep(w.t);
  expect(await w.there()).toEqual({ team: false, own: true });
});

test("a delete under way stops where it is once its team is listed, although its conversation has gone already", async () => {
  for (const recorded of [true, false]) {
    const w = await sessions();
    const conv = w.conv.team;
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 1_200; i++) await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: `line ${i}`, timestamp: 1 + i }); });
    const id = (await rowOf(w.t, conv))._id;
    const pass = () => w.t.mutation(internal.sessionDelete.purgeTemporary, { row_id: id });
    const left = () => w.t.run(async (ctx: any) => (await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect()).length);
    for (let i = 0; i < 40 && (await convOf(w.t, conv)); i++) await pass();
    expect(await convOf(w.t, conv)).toBeNull();
    expect((await rowOf(w.t, conv)).ran_in).toBe(`team:${w.team}`);
    // A delete that passed this point before the workspace was written down.
    if (!recorded) await w.t.run((ctx: any) => ctx.db.patch(id, { ran_in: undefined }));
    const before = await left();
    expect(before).toBeGreaterThan(0);
    await keep(w.t, recorded ? `team:${w.team}` : `user:${w.me}`);
    expect(await pass()).toEqual({ status: "kept" });
    expect(await left()).toBe(before);
    await keep(w.t);
    for (let i = 0; i < 40 && (await rowOf(w.t, conv)); i++) await pass();
    expect([await left(), await rowOf(w.t, conv)]).toEqual([0, null]);
  }
});

test("a delete stopped half way leaves no request behind", async () => {
  const w = await sessions();
  await deleteNow(w, w.conv.team);
  const id = (await rowOf(w.t, w.conv.team))._id;
  await w.t.run((ctx: any) => ctx.db.patch(id, { phase: "deleting", rescue_reason: "doc" }));
  await sweep(w.t);
  expect(await rowOf(w.t, w.conv.team)).toMatchObject({ phase: "permanent" });
  expect((await rowOf(w.t, w.conv.team)).delete_requested).toBeUndefined();
});

test("a setting that cannot be read deletes nothing for anybody and says so", async () => {
  const said = errors();
  for (const value of BROKEN) {
    const v = await vault();
    await raw(v.t, value);
    expect(await v.purge()).toEqual({ purged: 0 });
    expect(await v.stored()).toEqual({ "team-key": 1, "own-key": 1 });
  }
  const w = await sessions();
  await raw(w.t, BROKEN[0]!);
  await sweep(w.t);
  await sleep(5);
  expect(await w.there()).toEqual({ team: true, own: true });
  expect(said.filter((l) => l.includes("secret versions"))).toHaveLength(BROKEN.length);
  expect(said.some((l) => l.includes("temporary session sweep"))).toBe(true);
});

test("the list is replaced as a whole, and a workspace that does not exist changes nothing", async () => {
  const w = await setup();
  const read = () => w.t.run(async (ctx: any) => [...(await keptWorkspaces(ctx, "a test"))!]);
  expect(await keep(w.t, `team:${w.team}`, `team:${w.team}`)).toEqual({ workspaces: 1 });
  expect(await keep(w.t, `user:${w.me}`)).toEqual({ workspaces: 1 });
  for (const bad of ["everyone", "team:x", `team:${w.me}`]) await expect(keep(w.t, bad)).rejects.toThrow("nothing was changed");
  expect(await read()).toEqual([`user:${w.me}`]);
});
