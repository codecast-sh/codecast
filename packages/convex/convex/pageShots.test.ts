// Who may have a picture of a published page, and how much browser time it may take.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import { PAGE_SHOT_LIMITS } from "@codecast/shared/contracts/pageShot";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { kTokenFor, passwordHash, sha256Hex } from "./lib/artifactGates";

setDefaultTimeout(120_000);
afterEach(() => { setSystemTime(); });

const HOUR = 3_600_000;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Crew", created_at: 1, invite_code: "x" } as any);
    const people: Record<string, Id<"users">> = {};
    for (const name of ["owner", "mate", "stranger"]) {
      people[name] = await ctx.db.insert("users", { name, email: `${name}@example.test` } as any);
      await ctx.db.insert("api_tokens", { user_id: people[name], token_hash: await hashToken(`${name}-secret`), name, created_at: 1, last_used_at: 1, device_id: name } as any);
    }
    for (const name of ["owner", "mate"]) await ctx.db.insert("team_memberships", { user_id: people[name], team_id: team, role: "member", joined_at: 1 } as any);
    const page = (slug: string, more = {}) => ctx.db.insert("artifacts", { user_id: people.owner, slug, title: slug, version: 4, owner_key: "key", created_at: 1, updated_at: 1, ...more } as any);
    await page("open");
    await page("locked", { password_hash: await passwordHash("tulip", "locked") });
    await page("team", { team_gate: team });
    await page("mail", { email_gate: true });
    await page("gone", { expires_at: 5 });
    return { team, people };
  });
  let n = 0;
  const ask = async (who: string, slug: string) => {
    const pass = `pass-${++n}`;
    const res = await t.mutation(api.pageShots.pass, { api_token: presentToken(`${who}-secret`, who), slug, pass_hash: await sha256Hex(pass) });
    return { pass, res };
  };
  const admit = async (pass: string, k?: string) => t.mutation(internal.pageShots.admit, { pass, k, receipt_hash: await sha256Hex(`receipt ${pass}`) });
  const settle = (pass: string, seconds: number, receipt = `receipt ${pass}`) => t.mutation(internal.pageShots.settle, { pass, receipt, seconds });
  const draw = async (who: string, slug: string, k?: string) => admit((await ask(who, slug)).pass, k);
  const page = (slug: string, change: Record<string, unknown>) => t.run(async (ctx) => {
    const row = await ctx.db.query("artifacts").withIndex("by_slug", (q) => q.eq("slug", slug)).first();
    await ctx.db.patch(row!._id, change);
  });
  return { t, ...ids, ask, admit, settle, draw, page };
}

describe("who may have one", () => {
  test("an open page: anyone signed in, at the version it had", async () => {
    const { draw } = await setup();
    expect(await draw("stranger", "open")).toEqual({ ok: true, slug: "open", version: 4, keys: {} });
  });

  test("a page with a password: the pass alone never opens it, for the owner neither", async () => {
    const { ask, admit, draw } = await setup();
    for (const who of ["owner", "stranger"]) {
      const { pass, res } = await ask(who, "locked");
      expect(res).toEqual({ ok: true, version: 4, password: true });
      expect(await admit(pass)).toMatchObject({ ok: false, reason: "password" });
      expect(await draw(who, "locked", "wrong")).toMatchObject({ ok: false, reason: "password" });
    }
    const k = await kTokenFor(await passwordHash("tulip", "locked"), "locked");
    expect(await draw("stranger", "locked", k)).toMatchObject({ ok: true, keys: { k } });
  });

  test("a team page: a member, and nobody removed since the pass was made", async () => {
    const { t, people, ask, admit, draw } = await setup();
    expect((await draw("mate", "team") as any).keys.m).toStartWith(people.mate);
    expect((await ask("stranger", "team")).res).toMatchObject({ ok: false, reason: "not_found" });
    const { pass } = await ask("mate", "team");
    await t.run(async (ctx) => {
      for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === people.mate) await ctx.db.delete(m._id);
    });
    expect(await admit(pass)).toMatchObject({ ok: false, reason: "not_found" });
    expect((await ask("mate", "team")).res).toMatchObject({ ok: false, reason: "not_found" });
  });

  test("a team page someone may not open reads the same as no page at all", async () => {
    const { ask } = await setup();
    expect((await ask("stranger", "team")).res).toEqual((await ask("stranger", "never")).res);
  });

  test("an email page: its owner only; an expired one: nobody", async () => {
    const { draw, ask } = await setup();
    expect((await draw("owner", "mail") as any).keys.e).toBeString();
    expect((await ask("mate", "mail")).res).toMatchObject({ ok: false, reason: "email" });
    expect((await ask("owner", "gone")).res).toMatchObject({ ok: false, reason: "expired" });
  });
});

describe("a pass", () => {
  test("works once, refused or not", async () => {
    const { ask, admit } = await setup();
    const { pass } = await ask("owner", "open");
    expect((await admit(pass)).ok).toBe(true);
    expect(await admit(pass)).toMatchObject({ ok: false, reason: "pass" });
    const locked = await ask("owner", "locked");
    await admit(locked.pass);
    const k = await kTokenFor(await passwordHash("tulip", "locked"), "locked");
    expect(await admit(locked.pass, k)).toMatchObject({ ok: false, reason: "pass" });
  });

  test("is over after a minute, and stands for the version it was made for", async () => {
    const { ask, admit, page } = await setup();
    const start = Date.now();
    setSystemTime(start);
    const late = await ask("owner", "open");
    setSystemTime(start + PAGE_SHOT_LIMITS.pass_ttl_ms);
    expect(await admit(late.pass)).toMatchObject({ ok: false, reason: "pass" });
    const old = await ask("owner", "open");
    await page("open", { version: 5 });
    expect(await admit(old.pass)).toMatchObject({ ok: false, reason: "changed" });
  });

  test("one nobody asked for, and one asked for twice, open nothing", async () => {
    const { t, admit, ask } = await setup();
    expect(await admit("made up")).toMatchObject({ ok: false, reason: "pass" });
    const { pass } = await ask("owner", "open");
    const again = await t.mutation(api.pageShots.pass, { api_token: presentToken("stranger-secret", "stranger"), slug: "open", pass_hash: await sha256Hex(pass) });
    expect(again).toMatchObject({ ok: false, reason: "pass" });
    await expect(t.mutation(api.pageShots.pass, { slug: "open", pass_hash: await sha256Hex("x") })).rejects.toThrow("Authentication required");
  });
});

describe("browser time", () => {
  test("a day's time ends in a refusal that says when there is room again", async () => {
    const { t, people, draw } = await setup();
    const start = Date.now();
    setSystemTime(start);
    const page = await t.run((ctx) => ctx.db.query("artifacts").first());
    const spend = (user_id: Id<"users">, seconds: number, at: number, i: number) =>
      t.run((ctx) => ctx.db.insert("page_shots", { pass_hash: `h${user_id}${i}`, artifact_id: page!._id, version: 1, user_id, expires_at: 1, started_at: at, seconds, settled: true }));
    const { day_s, person_day_s, reserved_s } = PAGE_SHOT_LIMITS;
    await spend(people.owner, person_day_s - reserved_s, start - 20 * HOUR, 1);
    expect((await draw("owner", "open")).ok).toBe(true);
    expect(await draw("owner", "open")).toMatchObject({ ok: false, reason: "budget", retry_at: start + 4 * HOUR });
    expect((await draw("mate", "open")).ok).toBe(true);
    await spend(people.mate, day_s - person_day_s - reserved_s, start - 1 * HOUR, 2);
    expect(await draw("stranger", "open")).toMatchObject({ ok: false, reason: "budget" });
    setSystemTime(start + 4 * HOUR);
    expect((await draw("stranger", "open")).ok).toBe(true);
  });

  test("what was held goes back once the worker says what it used, and only the worker can", async () => {
    const { t, ask, admit, settle } = await setup();
    const { pass } = await ask("owner", "open");
    await admit(pass);
    const seconds = async () => (await t.run((ctx) => ctx.db.query("page_shots").first()))!.seconds;
    expect(await seconds()).toBe(PAGE_SHOT_LIMITS.reserved_s);
    expect(await settle(pass, 1, "a guess")).toEqual({ ok: false });
    expect(await settle(pass, 8.2)).toEqual({ ok: true });
    expect(await settle(pass, 0)).toEqual({ ok: false });
    expect(await seconds()).toBe(9);
  });

  test("a few at once, then busy until one is done or its time is over", async () => {
    const { ask, admit, settle, draw } = await setup();
    const start = Date.now();
    setSystemTime(start);
    const first = await ask("owner", "open");
    await admit(first.pass);
    for (let i = 1; i < PAGE_SHOT_LIMITS.at_once; i++) expect((await draw("owner", "open")).ok).toBe(true);
    expect(await draw("owner", "open")).toMatchObject({ ok: false, reason: "busy" });
    await settle(first.pass, 5);
    expect((await draw("owner", "open")).ok).toBe(true);
    expect(await draw("owner", "open")).toMatchObject({ ok: false, reason: "busy" });
    setSystemTime(start + PAGE_SHOT_LIMITS.reserved_s * 1000);
    expect((await draw("owner", "open")).ok).toBe(true);
  });
});
